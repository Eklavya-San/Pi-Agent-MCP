import { spawn, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { PiWebStatus } from "./types.js";
import { listActiveTasks, cancelPiTask } from "./runner.js";
import { listPersistedTasks } from "./task-store.js";
import { checkPiInstalled } from "./pi-bin.js";
import { loadPiConfig, setPiDefaultModel, savePiProvider } from "./pi-config.js";
import { getDashboardHtml } from "./web-html.js";
import { runPiDoctor } from "./doctor.js";
import { safeEqualString } from "./security.js";
import { computeAggregateMetrics } from "./metrics.js";

export const taskEvents = new EventEmitter();
taskEvents.setMaxListeners(100);
export interface TaskEvent {
  type: string;
  taskId?: string;
  data?: any;
  message?: string;
  [key: string]: any;
}
export function emitTaskEvent(event: TaskEvent): void {
  taskEvents.emit("task-event", event);
  if (event.type) taskEvents.emit(event.type, event);
}

export const DEFAULT_PORT = parseInt(process.env.PI_WEB_PORT || "7081", 10) || 7081;
const HOST = process.env.PI_WEB_HOST || "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const IS_LOOPBACK = LOOPBACK_HOSTS.has(HOST);
const SESSION_COOKIE_NAME = "pi_web_session";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const rateState = new Map<string, { count: number; resetAt: number }>();

export interface WebServerOptions {
  token?: string;
  host?: string;
}

function getTokenFilePath(): string {
  return process.env.PI_WEB_TOKEN_FILE || path.join(os.homedir(), ".pi-agent-mcp", "web-token");
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Resolves the active Web UI bearer token. Uses `explicitToken`, then
 * `PI_WEB_TOKEN`. For loopback binds only, generates and persists a CSPRNG
 * token with mode `0o600` when unset. Non-loopback binds fail closed without
 * an explicit token.
 */
export function getActiveWebToken(explicitToken?: string): string {
  if (explicitToken) return explicitToken;
  if (process.env.PI_WEB_TOKEN) return process.env.PI_WEB_TOKEN;
  if (!IS_LOOPBACK) return "";

  const tokenFile = getTokenFilePath();
  try {
    if (fs.existsSync(tokenFile)) {
      const existing = fs.readFileSync(tokenFile, "utf-8").trim();
      if (existing.length >= 16) return existing;
    }
  } catch {
    // Fall through to regenerate token file.
  }

  const generated = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const tempFile = `${tokenFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempFile, `${generated}\n`, { mode: 0o600 });
  fs.renameSync(tempFile, tokenFile);
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {
    // Best-effort permission tightening on non-POSIX filesystems.
  }
  return generated;
}

function parseHostname(hostHeader?: string): string | null {
  if (!hostHeader) return null;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedHostHeader(req: http.IncomingMessage, loopbackOnly: boolean): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  if (!loopbackOnly) return true;
  const hostname = parseHostname(hostHeader);
  return Boolean(hostname && LOOPBACK_HOSTS.has(hostname));
}

function isSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  try {
    return new URL(origin).host.toLowerCase() === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key) cookies[key] = value;
  }
  return cookies;
}

function getAuthMethod(req: http.IncomingMessage, activeToken: string): "bearer" | "cookie" | null {
  if (!activeToken) return null;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const candidate = authHeader.slice("Bearer ".length).trim();
    if (candidate && safeEqualString(candidate, activeToken)) return "bearer";
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken && safeEqualString(cookieToken, activeToken)) return "cookie";
  return null;
}

function sendJson(res: http.ServerResponse, statusCode: number, data: any): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(data));
}

function sendUnauthorizedHtml(res: http.ServerResponse): void {
  res.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Authentication Required | pi-agent-mcp</title></head>
<body style="font-family:system-ui,sans-serif;background:#0d0f12;color:#e2e8f0;padding:2rem;">
  <h1>Authentication Required</h1>
  <p>Open the tokenized dashboard URL printed by <code>pi-agent-mcp</code> on stderr, or pass <code>Authorization: Bearer &lt;token&gt;</code>.</p>
</body>
</html>`);
}

function rateLimited(req: http.IncomingMessage): boolean {
  const key = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const current = rateState.get(key);
  if (!current || current.resetAt <= now) {
    rateState.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  current.count += 1;
  return current.count > 120;
}

function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy();
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err: any) {
        reject(new Error(`Invalid JSON: ${err?.message}`));
      }
    });
    req.on("error", reject);
  });
}

async function checkProviderHealth(
  urlStr: string,
  timeoutMs = 2500
): Promise<{ reachable: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    const parsed = new URL(urlStr);
    if (!["http:", "https:"].includes(parsed.protocol))
      throw new Error("Only HTTP(S) provider URLs are supported");
    const client = parsed.protocol === "https:" ? https : http;
    return await new Promise((resolve) => {
      const req = client.request(
        parsed,
        { method: "GET", timeout: Math.min(Math.max(timeoutMs, 250), 10_000) },
        (res) => {
          res.resume();
          resolve({
            reachable: Boolean(res.statusCode && res.statusCode < 500),
            latencyMs: Date.now() - start,
          });
        }
      );
      req.on("error", (err) =>
        resolve({ reachable: false, latencyMs: Date.now() - start, error: err.message })
      );
      req.on("timeout", () => {
        req.destroy();
        resolve({ reachable: false, latencyMs: timeoutMs, error: "Timed out" });
      });
      req.end();
    });
  } catch (err: any) {
    return { reachable: false, latencyMs: Date.now() - start, error: err?.message };
  }
}

export function createWebServer(options: WebServerOptions = {}): http.Server {
  const bindHost = options.host || HOST;
  const loopbackOnly = isLoopbackHost(bindHost);
  const activeToken = getActiveWebToken(options.token);
  const csrfToken = randomBytes(24).toString("hex");

  return http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req, loopbackOnly)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }

      if (req.method === "OPTIONS") {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, { error: "Cross-origin requests are not allowed" });
          return;
        }
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-CSRF-Token",
          ...SECURITY_HEADERS,
        });
        res.end();
        return;
      }

      if (rateLimited(req)) {
        sendJson(res, 429, { error: "Rate limit exceeded" });
        return;
      }

      const reqUrl = new URL(req.url || "/", `http://${bindHost}`);
      const pathname = reqUrl.pathname;
      const isHtmlRoute = req.method === "GET" && (pathname === "/" || pathname === "/index.html");

      if (isHtmlRoute) {
        const queryToken = reqUrl.searchParams.get("token");
        if (queryToken && activeToken && safeEqualString(queryToken, activeToken)) {
          res.writeHead(302, {
            Location: pathname,
            "Set-Cookie": `${SESSION_COOKIE_NAME}=${activeToken}; HttpOnly; SameSite=Strict; Path=/`,
            "Cache-Control": "no-store",
            ...SECURITY_HEADERS,
          });
          res.end();
          return;
        }
      }

      const authMethod = getAuthMethod(req, activeToken);
      if (!authMethod) {
        if (isHtmlRoute) {
          sendUnauthorizedHtml(res);
        } else {
          sendJson(res, 401, { error: "Authentication required" });
        }
        return;
      }

      if (req.method === "POST") {
        if (!isSameOrigin(req)) {
          sendJson(res, 403, { error: "Cross-origin POST rejected" });
          return;
        }
        if (authMethod === "cookie") {
          const headerToken = req.headers["x-csrf-token"];
          if (typeof headerToken !== "string" || !safeEqualString(headerToken, csrfToken)) {
            sendJson(res, 403, { error: "Invalid or missing CSRF token" });
            return;
          }
        }
      }

      const getPort = () => res.socket?.localPort || DEFAULT_PORT;

      if (isHtmlRoute) {
        const html = getDashboardHtml().replace("__PI_CSRF_TOKEN__", csrfToken);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...SECURITY_HEADERS,
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/doctor") {
        try {
          sendJson(res, 200, await runPiDoctor());
        } catch (err: any) {
          sendJson(res, 500, { error: err?.message || "Doctor check failed" });
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/status") {
        const persisted = listPersistedTasks(500);
        sendJson(res, 200, {
          running: true,
          host: bindHost,
          port: getPort(),
          activeTasks: listActiveTasks(),
          history: persisted.slice(0, 20),
          metrics: computeAggregateMetrics(persisted),
          piBinary: checkPiInstalled(),
          uptimeSec: Math.floor(process.uptime()),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/metrics") {
        sendJson(res, 200, computeAggregateMetrics(listPersistedTasks(500)));
        return;
      }

      if (req.method === "GET" && pathname === "/api/tasks") {
        const limit = Math.min(
          100,
          Math.max(1, parseInt(reqUrl.searchParams.get("limit") || "50", 10) || 50)
        );
        sendJson(res, 200, { tasks: listPersistedTasks(limit) });
        return;
      }

      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...SECURITY_HEADERS,
        });
        res.write(
          `data: ${JSON.stringify({ type: "init", activeTasks: listActiveTasks(), tasks: listPersistedTasks(20) })}\n\n`
        );
        const onTaskEvent = (evt: TaskEvent) => {
          if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(evt)}\n\n`);
        };
        taskEvents.on("task-event", onTaskEvent);
        const timer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n");
        }, 15000);
        timer.unref();
        const cleanup = () => {
          taskEvents.off("task-event", onTaskEvent);
          clearInterval(timer);
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (req.method === "GET" && pathname === "/api/config") {
        sendJson(res, 200, loadPiConfig());
        return;
      }

      if (req.method === "POST" && pathname === "/api/config") {
        const body = await parseJsonBody(req);
        if (body.defaultProvider && body.defaultModel)
          setPiDefaultModel(body.defaultProvider, body.defaultModel);
        if (body.providerId && body.providerConfig)
          savePiProvider(body.providerId, body.providerConfig);
        sendJson(res, 200, { success: true, config: loadPiConfig() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/cancel") {
        const body = await parseJsonBody(req);
        if (
          typeof body?.taskId !== "string" ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(body.taskId)
        ) {
          sendJson(res, 400, { error: "Invalid taskId" });
          return;
        }
        sendJson(res, 200, { taskId: body.taskId, cancelled: cancelPiTask(body.taskId) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/test-provider") {
        const body = await parseJsonBody(req);
        if (typeof body?.url !== "string") {
          sendJson(res, 400, { error: "Missing or invalid url" });
          return;
        }
        const result = await checkProviderHealth(
          body.url,
          typeof body.timeoutMs === "number" ? body.timeoutMs : 2500
        );
        sendJson(res, 200, { url: body.url, ...result });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: any) {
      const message = err?.message || String(err);
      sendJson(res, /^(Invalid JSON|Request body too large)/.test(message) ? 400 : 500, {
        error: message,
      });
    }
  });
}

export function getWebJsPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  if (currentFile.endsWith("web.js") && fs.existsSync(currentFile)) return currentFile;
  const candidate = path.resolve(path.dirname(currentFile), "../build/web.js");
  return fs.existsSync(candidate) ? candidate : currentFile;
}

function getPidFilePath(port: number): string {
  const baseDir = process.env.PI_WEB_PID_DIR || path.join(os.homedir(), ".pi-agent-mcp");
  return path.join(baseDir, `web-${port}.pid`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function writePidFile(port: number, pid = process.pid): void {
  try {
    const pidFile = getPidFilePath(port);
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, `${pid}\n`, { mode: 0o600 });
  } catch {}
}

function removePidFile(port: number): void {
  try {
    fs.rmSync(getPidFilePath(port), { force: true });
  } catch {}
}

function findListeningPids(port: number): number[] {
  const pidFile = getPidFilePath(port);
  if (fs.existsSync(pidFile)) {
    try {
      const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
      if (isPidAlive(pid)) return [pid];
      removePidFile(port);
    } catch {}
  }

  try {
    if (process.platform === "win32") {
      const out = execSync("netstat -ano -p tcp", { encoding: "utf-8" });
      const pids = new Set<number>();
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.includes("LISTENING")) continue;
        const parts = trimmed.split(/\s+/);
        const localAddr = parts[1] || "";
        if (!localAddr.endsWith(`:${port}`)) continue;
        const pid = parseInt(parts.at(-1) || "", 10);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      return [...pids];
    }
    const lsof = execSync(`lsof -i :${port} -sTCP:LISTEN -t`, { encoding: "utf-8" }).trim();
    return lsof
      .split(/\r?\n/)
      .map((p) => parseInt(p.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

export async function getWebStatus(port = DEFAULT_PORT): Promise<PiWebStatus> {
  const url = `http://127.0.0.1:${port}`;
  let running = false;
  let pid: number | undefined;
  let activeTasksCount: number | undefined;
  const pids = findListeningPids(port);
  if (pids.length > 0) {
    pid = pids[0];
    running = true;
  }
  if (!running) {
    return { running: false, port, url };
  }
  if (running) {
    try {
      const token = getActiveWebToken();
      const statusData = await new Promise<{ healthy: boolean; activeTasksCount?: number }>(
        (resolve) => {
          const req = http.get(
            `${url}/api/status`,
            { timeout: 2000, headers: token ? { Authorization: `Bearer ${token}` } : undefined },
            (res) => {
              let body = "";
              res.on("data", (chunk) => (body += chunk));
              res.on("end", () => {
                try {
                  const parsed = JSON.parse(body);
                  resolve({
                    healthy:
                      res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300,
                    activeTasksCount: Array.isArray(parsed.activeTasks)
                      ? parsed.activeTasks.length
                      : undefined,
                  });
                } catch {
                  resolve({ healthy: false });
                }
              });
            }
          );
          req.on("error", () => resolve({ healthy: false }));
          req.on("timeout", () => {
            req.destroy();
            resolve({ healthy: false });
          });
        }
      );
      running = statusData.healthy;
      activeTasksCount = statusData.activeTasksCount;
    } catch {
      running = false;
    }
  }
  return {
    running,
    port,
    url,
    ...(pid !== undefined ? { pid } : {}),
    ...(activeTasksCount !== undefined ? { activeTasksCount } : {}),
  };
}

export async function startWebUi(port = DEFAULT_PORT): Promise<PiWebStatus> {
  const current = await getWebStatus(port);
  if (current.running) return current;
  const webJsPath = getWebJsPath();
  const token = getActiveWebToken();
  const child = spawn(process.execPath, [webJsPath, "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PI_WEB_PORT: String(port), ...(token ? { PI_WEB_TOKEN: token } : {}) },
  });
  if (child.pid) writePidFile(port, child.pid);
  child.unref();
  const startTime = Date.now();
  while (Date.now() - startTime < 5000) {
    const status = await getWebStatus(port);
    if (status.running) return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  return getWebStatus(port);
}

export async function stopWebUi(
  port = DEFAULT_PORT
): Promise<{ stopped: boolean; message: string }> {
  try {
    const pids = findListeningPids(port);
    if (pids.length === 0) {
      removePidFile(port);
      return { stopped: true, message: `No active Web UI process found on port ${port}` };
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (err: any) {
        if (err.code !== "ESRCH") throw err;
      }
    }
    removePidFile(port);
    return { stopped: true, message: `Terminated Pi Web process on port ${port}` };
  } catch (err: any) {
    return { stopped: false, message: `Failed to stop Pi Web: ${err?.message || String(err)}` };
  }
}

export function parsePortArg(): number {
  const idx = process.argv.indexOf("--port");
  if (idx >= 0 && process.argv[idx + 1]) {
    const parsed = parseInt(process.argv[idx + 1], 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return parseInt(process.env.PI_WEB_PORT || "7081", 10) || DEFAULT_PORT;
}

const isMain = Boolean(
  process.argv[1] &&
  !process.argv[1].includes("vitest") &&
  (process.argv[1] === fileURLToPath(import.meta.url) ||
    process.argv[1].includes("web.js") ||
    process.argv.includes("--port"))
);
if (isMain) {
  if (!IS_LOOPBACK && !process.env.PI_WEB_TOKEN) {
    process.stderr.write(
      `Error: PI_WEB_HOST (${HOST}) is non-loopback and PI_WEB_TOKEN is not set. Refusing to start.\n`
    );
    process.exit(1);
  }
  const token = getActiveWebToken();
  const port = parsePortArg();
  const server = createWebServer({ token });
  server.listen(port, HOST, () => {
    writePidFile(port, process.pid);
    process.stderr.write(
      `Pi Agent Web Dashboard running on http://${HOST}:${port}/?token=${token}\n`
    );
  });
  const cleanupPid = () => {
    removePidFile(port);
    process.exit(0);
  };
  process.on("SIGINT", cleanupPid);
  process.on("SIGTERM", cleanupPid);
}
