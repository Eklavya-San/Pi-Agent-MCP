import { describe, it, expect } from "vitest";
import { runVerificationPipeline } from "../src/verify.js";

describe("Verification pipeline", () => {
  it("passes required checks that exit successfully", async () => {
    const result = await runVerificationPipeline(process.cwd(), {
      commands: [{ name: "ok", command: "node -e \"process.stdout.write('ok')\"", required: true }],
    });
    expect(result.passed).toBe(true);
    expect(result.checks[0].passed).toBe(true);
    expect(result.checks[0].stdout).toContain("ok");
  });

  it("blocks approval when a required check fails", async () => {
    const result = await runVerificationPipeline(process.cwd(), {
      commands: [
        {
          name: "fail",
          command: "node -e \"process.stderr.write('bad'); process.exit(2)\"",
          required: true,
        },
      ],
    });
    expect(result.passed).toBe(false);
    expect(result.checks[0].exitCode).toBe(2);
    expect(result.checks[0].stderr).toContain("bad");
  });

  it("captures timeouts asynchronously without blocking the event loop", async () => {
    let ticked = false;
    const timer = setTimeout(() => {
      ticked = true;
    }, 50);
    try {
      const result = await runVerificationPipeline(process.cwd(), {
        timeoutMs: 1000,
        commands: [
          { name: "timeout", command: 'node -e "setTimeout(() => {}, 5000)"', required: true },
        ],
      });
      expect(result.passed).toBe(false);
      expect(result.checks[0].timedOut).toBe(true);
      expect(ticked).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  });

  it("aborts running verification when AbortSignal fires", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const result = await runVerificationPipeline(process.cwd(), {
      timeoutMs: 5000,
      signal: controller.signal,
      commands: [
        { name: "abort", command: 'node -e "setTimeout(() => {}, 5000)"', required: true },
      ],
    });
    expect(result.passed).toBe(false);
    expect(result.checks[0].stderr).toContain("cancelled");
  });
});
