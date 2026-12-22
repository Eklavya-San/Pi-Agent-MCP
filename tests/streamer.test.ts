import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";

describe("Terminal Streamer CLI (pi-live.js & pi-stream.js)", () => {
  const rootDir = resolve(__dirname, "..");
  const piLivePath = resolve(rootDir, "bin/pi-live.js");
  const piStreamPath = resolve(rootDir, "bin/pi-stream.js");

  it("pi-live.js without arguments should exit with code 1 and print usage", () => {
    const res = spawnSync(process.execPath, [piLivePath], { encoding: "utf-8" });
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain("Usage: pi-live");
  });

  it("pi-live.js with --help should exit with code 1 and print usage", () => {
    const res = spawnSync(process.execPath, [piLivePath, "--help"], { encoding: "utf-8" });
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain("Usage: pi-live");
  });

  it("pi-stream.js should parse JSON event streams and output formatted text", () => {
    const mockScriptPath = join(tmpdir(), `mock-pi-${Date.now()}.mjs`);
    const scriptContent = `const events = [
  { type: "message_update", assistantMessageEvent: { type: "thinking_start" } },
  { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "calculating..." } },
  { type: "message_update", assistantMessageEvent: { type: "thinking_end" } },
  { type: "tool_execution_start", tool: "bash", args: { command: "ls" } },
  { type: "tool_execution_end", tool: "bash" },
  { type: "message_update", assistantMessageEvent: { type: "text_start" } },
  { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Task finished successfully." } },
];
for (const ev of events) console.log(JSON.stringify(ev));
`;
    writeFileSync(mockScriptPath, scriptContent, "utf-8");

    try {
      const res = spawnSync(process.execPath, [piStreamPath, "dummy task"], {
        env: {
          ...process.env,
          PI_BIN: mockScriptPath,
        },
        encoding: "utf-8",
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Thinking:");
      expect(res.stdout).toContain("calculating...");
      expect(res.stdout).toContain("⚙️  [bash]");
      expect(res.stdout).toContain("Done");
      expect(res.stdout).toContain("Task finished successfully.");
    } finally {
      try {
        unlinkSync(mockScriptPath);
      } catch {}
    }
  });
});
