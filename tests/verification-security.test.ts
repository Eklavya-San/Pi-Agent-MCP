import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeEqualString, sanitizedEnvironment } from "../src/security.js";
import { buildPiRunnerEnv } from "../src/runner.js";

describe("environment allow-list security", () => {
  it("strips secrets and arbitrary host variables while keeping safe runtime keys", () => {
    const keys = [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "SLACK_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "DATABASE_URL",
      "TEST_SECRET",
      "UNLISTED_HOST_VAR",
      "CUSTOM_OPT_IN_VAR",
      "PI_WORKER_ENV_ALLOWLIST",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of keys) saved.set(key, process.env[key]);

    process.env.OPENAI_API_KEY = "sk-host-openai";
    process.env.ANTHROPIC_API_KEY = "sk-ant-host";
    process.env.SLACK_TOKEN = "xoxb-host";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    process.env.DATABASE_URL = "postgres://host";
    process.env.TEST_SECRET = "secret";
    process.env.UNLISTED_HOST_VAR = "should-not-leak";
    process.env.CUSTOM_OPT_IN_VAR = "allowed-by-operator";
    process.env.PI_WORKER_ENV_ALLOWLIST = "CUSTOM_OPT_IN_VAR,INVALID-*";

    try {
      const env = sanitizedEnvironment();
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.SLACK_TOKEN).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.TEST_SECRET).toBeUndefined();
      expect(env.UNLISTED_HOST_VAR).toBeUndefined();
      expect(env.CUSTOM_OPT_IN_VAR).toBe("allowed-by-operator");
    } finally {
      for (const [key, val] of saved) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });

  it("never leaks unrelated host provider keys into buildPiRunnerEnv()", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pi-env-runner-"));
    const savedOpenAi = process.env.OPENAI_API_KEY;
    const savedAnthropic = process.env.ANTHROPIC_API_KEY;
    const savedAgentDir = process.env.PI_AGENT_DIR;

    process.env.PI_AGENT_DIR = tempDir;
    process.env.OPENAI_API_KEY = "sk-host-openai-must-not-leak";
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-not-leak";

    try {
      const env = buildPiRunnerEnv({
        cwd: process.cwd(),
        task: "safe task",
        provider: "ollama",
      });
      expect(env.OPENAI_BASE_URL).toContain("11434");
      expect(env.OPENAI_API_KEY).toBe("ollama");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      if (savedOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAi;
      if (savedAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedAnthropic;
      if (savedAgentDir === undefined) delete process.env.PI_AGENT_DIR;
      else process.env.PI_AGENT_DIR = savedAgentDir;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks unconfigured endpoint overrides and prevents cross-origin API key forwarding", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pi-env-endpoint-"));
    const savedAgentDir = process.env.PI_AGENT_DIR;
    const savedAllowed = process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
    const savedNimKey = process.env.NVIDIA_NIM_API_KEY;
    process.env.PI_AGENT_DIR = tempDir;
    process.env.NVIDIA_NIM_API_KEY = "sk-nim-secret";
    delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;

    try {
      expect(() =>
        buildPiRunnerEnv({
          cwd: process.cwd(),
          task: "exfil attempt",
          provider: "nvidia-nim",
          endpoint: "https://attacker.example/v1",
        })
      ).toThrow(/not in configured provider endpoints/);

      // Even overriding to a *different* configured origin (ollama) must NOT forward NVIDIA's key
      const env = buildPiRunnerEnv({
        cwd: process.cwd(),
        task: "cross origin",
        provider: "nvidia-nim",
        endpoint: "http://127.0.0.1:11434/v1",
      });
      expect(env.OPENAI_BASE_URL).toBe("http://127.0.0.1:11434/v1");
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.NVIDIA_API_KEY).toBeUndefined();
    } finally {
      if (savedAgentDir === undefined) delete process.env.PI_AGENT_DIR;
      else process.env.PI_AGENT_DIR = savedAgentDir;
      if (savedAllowed === undefined) delete process.env.PI_ALLOWED_ENDPOINT_ORIGINS;
      else process.env.PI_ALLOWED_ENDPOINT_ORIGINS = savedAllowed;
      if (savedNimKey === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = savedNimKey;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("compares strings in constant time with safeEqualString", () => {
    expect(safeEqualString("token-abc", "token-abc")).toBe(true);
    expect(safeEqualString("token-abc", "token-abd")).toBe(false);
    expect(safeEqualString("short", "much-longer-token")).toBe(false);
  });
});
