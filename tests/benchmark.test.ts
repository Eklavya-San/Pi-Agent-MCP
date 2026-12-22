import { describe, expect, it } from "vitest";
import http from "node:http";
import {
  formatComparisonMarkdown,
  loadBenchmarkTasks,
  runBenchmarkDryRun,
  runReviewerAudit,
} from "../src/benchmark.js";

describe("benchmark suite and reviewer audit", () => {
  it("contains 20 valid benchmark tasks that all fail their initial check", async () => {
    const tasks = loadBenchmarkTasks();
    expect(tasks.length).toBe(20);

    const dryRun = await runBenchmarkDryRun();
    expect(dryRun.totalTasks).toBe(20);
    expect(dryRun.unexpectedlyPassing).toEqual([]);
    expect(dryRun.initiallyFailing).toBe(20);
    expect(dryRun.auditCases).toBe(6);
    expect(dryRun.valid).toBe(true);
  }, 30_000);

  it("scores reviewer catchRate and falseApprovalRate accurately on planted-bug diffs", async () => {
    let call = 0;
    const server = http.createServer((_req, res) => {
      call += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      // Falsely approve 1 out of 6 buggy diffs to verify scoring
      const verdict = call === 1 ? "APPROVED" : "NEEDS_REVISION";
      const content = JSON.stringify({
        verdict,
        summary: verdict === "APPROVED" ? "Missed bug" : "Caught planted defect",
        specCompliance: {
          compliant: verdict === "APPROVED",
          missingRequirements: [],
          unrequestedChanges: [],
        },
        qualityAudit: {
          issues:
            verdict === "APPROVED"
              ? []
              : [{ severity: "CRITICAL", description: "Bug found", file: "" }],
          strengths: [],
        },
      });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as any).port;
    const savedAllowed = process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
    process.env.PI_ALLOWED_ENDPOINT_ORIGINS = `http://127.0.0.1:${port}`;

    try {
      const report = await runReviewerAudit({
        provider: "ollama",
        endpoint: `http://127.0.0.1:${port}/v1`,
      });
      expect(report.totalCases).toBe(6);
      expect(report.falseApprovedCount).toBe(1);
      expect(report.caughtCount).toBe(5);
      expect(report.falseApprovalRate).toBe(16.7);
      expect(report.catchRate).toBe(83.3);
    } finally {
      if (savedAllowed === undefined) delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
      else process.env.PI_ALLOWED_ENDPOINT_ORIGINS = savedAllowed;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("formats side-by-side comparison markdown table", () => {
    const md = formatComparisonMarkdown([
      {
        mode: "worker",
        provider: "ollama",
        model: "qwen2.5-coder:32b",
        timestamp: "2026-12-22T00:00:00.000Z",
        totalTasks: 20,
        passedTasks: 16,
        approvedTasks: 15,
        passRate: 80,
        reviewApprovalRate: 93.8,
        avgRepairRounds: 0.6,
        avgDurationMs: 12000,
        totalEstimatedPaidTokensSaved: 18500,
        tasks: [],
      },
    ]);
    expect(md).toContain("| Provider | Model | Tasks |");
    expect(md).toContain(
      "| ollama | qwen2.5-coder:32b | 16/20 | 80% | 93.8% | 0.6 | 12s | 18,500 |"
    );
  });
});
