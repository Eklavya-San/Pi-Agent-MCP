import { describe, expect, it, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeAggregateMetrics, estimatePaidTokensSaved } from "../src/metrics.js";
import { createWebServer } from "../src/web.js";

describe("metrics aggregator and /api/metrics", () => {
  const TEST_TOKEN = "test-metrics-token-123456";
  let server: http.Server;
  let port: number;
  let tempDir: string;
  let origStore: string | undefined;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "pi-metrics-"));
    origStore = process.env.PI_TASK_STORE;
    process.env.PI_TASK_STORE = join(tempDir, "tasks.json");
    server = createWebServer({ token: TEST_TOKEN });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => {
        port = (server.address() as any).port;
        resolve();
      })
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (origStore === undefined) delete process.env.PI_TASK_STORE;
    else process.env.PI_TASK_STORE = origStore;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("handles empty task lists cleanly", () => {
    const m = computeAggregateMetrics([]);
    expect(m.totalTasks).toBe(0);
    expect(m.passRate).toBe(0);
    expect(m.reviewApprovalRate).toBe(0);
    expect(m.avgRepairRounds).toBe(0);
    expect(m.avgDurationMs).toBe(0);
    expect(m.totalEstimatedPaidTokensSaved).toBe(0);
  });

  it("computes pass rate, approval rate, repair rounds, duration, and token savings", () => {
    expect(estimatePaidTokensSaved("abcd", "x".repeat(400), "y".repeat(400))).toBe(199);
    expect(estimatePaidTokensSaved("x".repeat(100), "a", "b")).toBe(0);

    const m = computeAggregateMetrics([
      {
        id: "t1",
        status: "APPROVED",
        task: "a",
        cwd: "/tmp",
        retryCount: 1,
        durationMs: 2000,
        changedFiles: ["a.ts"],
        reviewStatus: "APPROVED",
        estimatedTokens: 500,
        estimatedPaidTokensSaved: 400,
      },
      {
        id: "t2",
        status: "FAILED",
        task: "b",
        cwd: "/tmp",
        retryCount: 2,
        durationMs: 4000,
        changedFiles: [],
        reviewStatus: "NEEDS_REVISION",
        estimatedTokens: 300,
        estimatedPaidTokensSaved: 100,
      },
      {
        id: "t3",
        status: "CANCELLED",
        task: "c",
        cwd: "/tmp",
        retryCount: 0,
        changedFiles: [],
      },
      {
        id: "t4",
        status: "APPROVED",
        task: "d",
        cwd: "/tmp",
        retryCount: 0,
        durationMs: 3000,
        changedFiles: ["d.ts"],
        reviewStatus: "APPROVED",
        estimatedTokens: 200,
        estimatedPaidTokensSaved: 150,
      },
    ]);

    expect(m.totalTasks).toBe(4);
    expect(m.completedTasks).toBe(4);
    expect(m.approvedTasks).toBe(2);
    expect(m.passRate).toBe(50);
    expect(m.reviewApprovalRate).toBe(66.7);
    expect(m.avgRepairRounds).toBe(0.8);
    expect(m.avgDurationMs).toBe(3000);
    expect(m.totalEstimatedWorkerTokens).toBe(1000);
    expect(m.totalEstimatedPaidTokensSaved).toBe(650);
  });

  it("exposes authenticated GET /api/metrics", async () => {
    const unauth = await fetch(`http://127.0.0.1:${port}/api/metrics`);
    expect(unauth.status).toBe(401);

    const res = await fetch(`http://127.0.0.1:${port}/api/metrics`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveProperty("passRate");
    expect(data).toHaveProperty("reviewApprovalRate");
    expect(data).toHaveProperty("totalEstimatedPaidTokensSaved");
  });
});
