import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import { mkdtempSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createWebServer, DEFAULT_PORT } from "../src/web.js";

describe("Web Server REST API", () => {
  const TEST_TOKEN = "test-web-server-token-abcdef012345";
  const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
  let server: http.Server;
  let testPort: number;
  let tempDir: string;
  let origAgentDir: string | undefined;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "pi-web-test-"));
    origAgentDir = process.env.PI_AGENT_DIR;
    process.env.PI_AGENT_DIR = tempDir;

    server = createWebServer({ token: TEST_TOKEN });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        testPort = addr.port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (origAgentDir !== undefined) {
      process.env.PI_AGENT_DIR = origAgentDir;
    } else {
      delete process.env.PI_AGENT_DIR;
    }
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("should have DEFAULT_PORT set to 7081", () => {
    expect(DEFAULT_PORT).toBe(7081);
  });

  it("rejects unauthenticated requests even on loopback", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/status`);
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();

    const postRes = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "x" }),
    });
    expect(postRes.status).toBe(401);
  });

  it("should handle same-origin OPTIONS without wildcard CORS", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/status`, {
      method: "OPTIONS",
      headers: { Origin: `http://127.0.0.1:${testPort}` },
    });
    expect([200, 204]).toContain(res.status);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("rejects cross-origin OPTIONS and POST requests", async () => {
    const optRes = await fetch(`http://127.0.0.1:${testPort}/api/status`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(optRes.status).toBe(403);

    const postRes = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ taskId: "non-existent" }),
    });
    expect(postRes.status).toBe(403);
  });

  it("rejects unexpected Host headers to defend against DNS rebinding", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: testPort,
          path: "/api/status",
          headers: { ...authHeaders, Host: "attacker.example" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("exchanges ?token= for HttpOnly SameSite=Strict cookie and enforces CSRF on cookie POSTs", async () => {
    const loginRes = await fetch(`http://127.0.0.1:${testPort}/?token=${TEST_TOKEN}`, {
      redirect: "manual",
    });
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("location")).toBe("/");
    const setCookie = loginRes.headers.get("set-cookie") || "";
    expect(setCookie).toContain("pi_web_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookiePair = setCookie.split(";")[0];

    const htmlRes = await fetch(`http://127.0.0.1:${testPort}/`, {
      headers: { Cookie: cookiePair },
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    const match = html.match(/name="pi-csrf-token"\s+content="([^"]+)"/);
    expect(match).not.toBeNull();
    const csrfToken = match![1];
    expect(csrfToken).not.toBe("__PI_CSRF_TOKEN__");

    // Cookie POST without CSRF token must fail with 403
    const noCsrfRes = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "non-existent-task" }),
    });
    expect(noCsrfRes.status).toBe(403);

    // Cookie POST with valid CSRF token succeeds
    const okRes = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ taskId: "non-existent-task" }),
    });
    expect(okRes.status).toBe(200);
  });

  it("should return status on GET /api/status without wildcard CORS header", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/status`, {
      headers: authHeaders,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const data = await res.json();
    expect(data.running).toBe(true);
    expect(data.port).toBe(testPort);
    expect(Array.isArray(data.activeTasks)).toBe(true);
    expect(typeof data.piBinary).toBe("object");
    expect(typeof data.piBinary.installed).toBe("boolean");
    expect(typeof data.uptimeSec).toBe("number");
  });

  it("should return config on GET /api/config", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/config`, {
      headers: authHeaders,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data.providers)).toBe(true);
    expect(data.defaultProvider).toBeDefined();
    expect(data.defaultModel).toBeDefined();
  });

  it("should update default model and save provider on POST /api/config", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/config`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultProvider: "ollama",
        defaultModel: "qwen2.5-coder:32b",
        providerId: "test-vllm",
        providerConfig: {
          name: "Test vLLM Provider",
          baseUrl: "http://localhost:8000/v1",
          defaultModel: "deepseek-coder",
        },
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.config.defaultProvider).toBe("ollama");
    expect(data.config.defaultModel).toBe("qwen2.5-coder:32b");
    expect(data.config.providers.some((p: any) => p.id === "test-vllm")).toBe(true);
  });

  it("should handle task cancellation on POST /api/cancel", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "non-existent-task" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.taskId).toBe("non-existent-task");
    expect(data.cancelled).toBe(false);
  });

  it("should return 400 on POST /api/cancel with missing taskId", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBeDefined();
  });

  it("should test provider reachability on POST /api/test-provider for reachable endpoint", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/test-provider`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${testPort}/api/status`, timeoutMs: 2000 }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.reachable).toBe(true);
    expect(data.url).toBe(`http://127.0.0.1:${testPort}/api/status`);
    expect(typeof data.latencyMs).toBe("number");
    expect(data.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("should test provider reachability on POST /api/test-provider for unreachable endpoint", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/test-provider`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1:59999", timeoutMs: 500 }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.reachable).toBe(false);
    expect(data.url).toBe("http://127.0.0.1:59999");
    expect(typeof data.latencyMs).toBe("number");
    expect(data.error).toBeDefined();
  });

  it("should return 400 on POST /api/test-provider with missing url", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/test-provider`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBeDefined();
  });

  it("should return HTML on authenticated GET /", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/`, { headers: authHeaders });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const text = await res.text();
    expect(text).toContain("Pi Agent");
  });

  it("should return 404 for unknown endpoints", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/unknown-endpoint`, {
      headers: authHeaders,
    });
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.error).toBe("Not found");
  });

  it("should return 400 for malformed JSON body on POST", async () => {
    const res = await fetch(`http://127.0.0.1:${testPort}/api/cancel`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: "{ malformed json",
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Invalid JSON");
  });
});
