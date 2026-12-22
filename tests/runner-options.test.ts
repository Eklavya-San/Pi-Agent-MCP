import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { buildPiRunnerEnv, buildRunnerEnv, runPiTask } from "../src/runner.js";
import { writeFileSync, unlinkSync, rmSync, mkdirSync, mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

describe("Pi Runner Environment & Options", () => {
  const originalAgentDir = process.env.PI_AGENT_DIR;
  const originalAllowed = process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
  let tempAgentDir: string;

  beforeEach(() => {
    tempAgentDir = mkdtempSync(join(tmpdir(), "pi-runner-env-"));
    process.env.PI_AGENT_DIR = tempAgentDir;
    delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = originalAgentDir;
    if (originalAllowed === undefined) delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
    else process.env.PI_ALLOWED_ENDPOINT_ORIGINS = originalAllowed;
    delete process.env.FREETOKEN_BASE_URL;
    delete process.env.FREETOKEN_MODEL;
    rmSync(tempAgentDir, { recursive: true, force: true });
  });

  it("should configure configured freetoken provider environment variables", () => {
    process.env.FREETOKEN_BASE_URL = "http://127.0.0.1:10346/v1";
    process.env.FREETOKEN_MODEL = "test-model";
    const env = buildPiRunnerEnv({
      cwd: process.cwd(),
      task: "sample task",
      provider: "freetoken",
    });
    expect(env.OPENAI_BASE_URL).toContain("10346");
    expect(env.FREETOKEN_BASE_URL).toBeDefined();
  });

  it("should configure custom provider environment variables", () => {
    const env = buildPiRunnerEnv({
      cwd: process.cwd(),
      task: "sample task",
      provider: "nvidia-nim",
      apiKey: "custom-nim-key",
    });
    expect(env.OPENAI_BASE_URL).toContain("integrate.api.nvidia.com");
    expect(env.NVIDIA_API_KEY).toBe("custom-nim-key");
    expect(env.OPENAI_API_KEY).toBe("custom-nim-key");
  });

  it("should support endpoint and apiKey overrides when origin is allow-listed", () => {
    process.env.PI_ALLOWED_ENDPOINT_ORIGINS = "http://custom-endpoint:9000";
    const env = buildRunnerEnv({
      cwd: process.cwd(),
      task: "test task",
      provider: "ollama",
      endpoint: "http://custom-endpoint:9000/v1",
      apiKey: "secret-token",
    });
    expect(env.OPENAI_BASE_URL).toBe("http://custom-endpoint:9000/v1");
    expect(env.OPENAI_API_KEY).toBe("secret-token");
  });
});

describe("Headless runPiTask Execution", () => {
  const originalAgentDir = process.env.PI_AGENT_DIR;
  const originalAllowed = process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
  let tempAgentDir: string;
  let mockReviewer: http.Server;
  let reviewerEndpoint: string;
  const testWorkspace = join(tmpdir(), `pi-test-workspace-${Date.now()}`);
  const mockScriptPath = join(tmpdir(), `mock-pi-runner-${Date.now()}.mjs`);

  beforeEach(async () => {
    tempAgentDir = mkdtempSync(join(tmpdir(), "pi-runner-agent-"));
    process.env.PI_AGENT_DIR = tempAgentDir;
    mkdirSync(testWorkspace, { recursive: true });
    writeFileSync(
      mockScriptPath,
      `console.log("Processing task...");\nconsole.log("Done with mock task.");\n`,
      "utf-8"
    );
    process.env.PI_BIN = mockScriptPath;

    mockReviewer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verdict: "APPROVED",
                  summary: "Mock review approved.",
                  specCompliance: {
                    compliant: true,
                    missingRequirements: [],
                    unrequestedChanges: [],
                  },
                  qualityAudit: { issues: [], strengths: ["Clean"] },
                }),
              },
            },
          ],
        })
      );
    });
    await new Promise<void>((resolve) =>
      mockReviewer.listen(0, "127.0.0.1", () => {
        const port = (mockReviewer.address() as any).port;
        reviewerEndpoint = `http://127.0.0.1:${port}/v1`;
        process.env.PI_ALLOWED_ENDPOINT_ORIGINS = `http://127.0.0.1:${port}`;
        resolve();
      })
    );
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => mockReviewer.close(() => resolve()));
    delete process.env.PI_BIN;
    if (originalAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = originalAgentDir;
    if (originalAllowed === undefined) delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
    else process.env.PI_ALLOWED_ENDPOINT_ORIGINS = originalAllowed;
    try {
      unlinkSync(mockScriptPath);
    } catch {}
    try {
      rmSync(testWorkspace, { recursive: true, force: true });
    } catch {}
    try {
      rmSync(tempAgentDir, { recursive: true, force: true });
    } catch {}
  });

  it("should execute task and return a structured result without touching the primary workspace", async () => {
    const result = await runPiTask({
      cwd: testWorkspace,
      task: "Test running headless task",
      endpoint: reviewerEndpoint,
      timeoutMs: 5000,
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.taskId).toMatch(/^pi-/);
    expect(result.cwd).toBe(testWorkspace);
    expect(result.output).toContain("Processing task...");
    expect(result.output).toContain("Done with mock task.");
    expect(Array.isArray(result.filesChanged)).toBe(true);
    expect(typeof result.diffSummary).toBe("string");
    expect(typeof result.durationMs).toBe("number");
  });
});
