import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizedEnvironment } from "./security.js";
import { evaluateCommandPolicy } from "./command-policy.js";
import { loadRepoConfig } from "./repo-config.js";
import { resolveSandboxCommandInvocation } from "./sandbox.js";

export interface VerificationCheck {
  name: string;
  command: string;
  required: boolean;
  passed: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface VerificationResult {
  passed: boolean;
  checks: VerificationCheck[];
}

export interface VerificationCommand {
  name: string;
  command: string;
  required: boolean;
}

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function hasScript(cwd: string, name: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8"));
    return typeof pkg?.scripts?.[name] === "string";
  } catch {
    return false;
  }
}

function hasMakefileTestTarget(cwd: string): boolean {
  const makefile = join(cwd, "Makefile");
  if (!existsSync(makefile)) return false;
  try {
    const content = readFileSync(makefile, "utf-8");
    return /^test\s*:/m.test(content);
  } catch {
    return false;
  }
}

function detectLanguageChecks(cwd: string): VerificationCommand[] {
  const checks: VerificationCommand[] = [];

  // Node / npm
  if (existsSync(join(cwd, "package.json"))) {
    if (hasScript(cwd, "test")) checks.push({ name: "tests", command: "npm test", required: true });
    if (hasScript(cwd, "typecheck"))
      checks.push({ name: "typecheck", command: "npm run typecheck", required: true });
    else if (hasScript(cwd, "build"))
      checks.push({ name: "build", command: "npm run build", required: true });
    if (hasScript(cwd, "lint"))
      checks.push({ name: "lint", command: "npm run lint", required: true });
    return checks;
  }

  // Python (pytest)
  if (
    existsSync(join(cwd, "pyproject.toml")) ||
    existsSync(join(cwd, "pytest.ini")) ||
    existsSync(join(cwd, "setup.cfg")) ||
    existsSync(join(cwd, "requirements.txt"))
  ) {
    checks.push({ name: "pytest", command: "pytest", required: true });
  }

  // Go
  if (existsSync(join(cwd, "go.mod"))) {
    checks.push({ name: "go-test", command: "go test ./...", required: true });
    checks.push({ name: "go-vet", command: "go vet ./...", required: true });
  }

  // Rust
  if (existsSync(join(cwd, "Cargo.toml"))) {
    checks.push({ name: "cargo-test", command: "cargo test", required: true });
    checks.push({ name: "cargo-check", command: "cargo check", required: true });
  }

  // Maven
  if (existsSync(join(cwd, "pom.xml"))) {
    checks.push({ name: "maven-test", command: "mvn test", required: true });
  }

  // Gradle
  if (existsSync(join(cwd, "build.gradle")) || existsSync(join(cwd, "build.gradle.kts"))) {
    const isWin = process.platform === "win32";
    const wrapper = isWin
      ? existsSync(join(cwd, "gradlew.bat"))
        ? "gradlew.bat"
        : "gradle"
      : existsSync(join(cwd, "gradlew"))
        ? "./gradlew"
        : "gradle";
    checks.push({ name: "gradle-test", command: `${wrapper} test`, required: true });
  }

  // Make (only add if nothing more specific matched and Makefile explicitly has test:)
  if (checks.length === 0 && hasMakefileTestTarget(cwd)) {
    checks.push({ name: "make-test", command: "make test", required: true });
  }

  return checks;
}

export function defaultVerificationCommands(cwd: string): VerificationCommand[] {
  const repoConfig = loadRepoConfig(cwd);
  const checks: VerificationCommand[] = repoConfig?.verify
    ? repoConfig.verify.map((entry) => ({
        name: entry.name,
        command: entry.command,
        required: entry.required !== false,
      }))
    : detectLanguageChecks(cwd);

  const custom = process.env.PI_VERIFY_COMMAND;
  if (custom) checks.push({ name: "custom", command: custom, required: true });
  return checks;
}

function killProcess(child: ReturnType<typeof spawn>): void {
  try {
    child.kill("SIGTERM");
  } catch {}
  const killer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {}
  }, 2000);
  killer.unref();
}

function runCheckAsync(
  cwd: string,
  definition: { name: string; command: string; required?: boolean },
  timeoutMs: number,
  signal?: AbortSignal
): Promise<VerificationCheck> {
  const started = Date.now();

  if (signal?.aborted) {
    return Promise.resolve({
      name: definition.name,
      command: definition.command,
      required: definition.required !== false,
      passed: false,
      exitCode: null,
      stdout: "",
      stderr: "Verification cancelled",
      durationMs: 0,
      timedOut: false,
    });
  }

  const policyDecision = evaluateCommandPolicy(definition.command);
  if (!policyDecision.allowed) {
    return Promise.resolve({
      name: definition.name,
      command: definition.command,
      required: definition.required !== false,
      passed: false,
      exitCode: null,
      stdout: "",
      stderr: `Blocked by command policy: ${policyDecision.reason}`,
      durationMs: Date.now() - started,
      timedOut: false,
    });
  }

  return new Promise<VerificationCheck>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    let invocation;
    try {
      invocation = resolveSandboxCommandInvocation(definition.command, sanitizedEnvironment(), cwd);
    } catch (err: any) {
      resolve({
        name: definition.name,
        command: definition.command,
        required: definition.required !== false,
        passed: false,
        exitCode: null,
        stdout: "",
        stderr: `Sandbox configuration error: ${err?.message || String(err)}`,
        durationMs: Date.now() - started,
        timedOut: false,
      });
      return;
    }

    const child =
      invocation.mode === "docker"
        ? spawn(invocation.command, invocation.args, {
            cwd,
            env: invocation.env,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn(invocation.command, {
            cwd,
            env: invocation.env,
            shell: true,
            stdio: ["ignore", "pipe", "pipe"],
          });

    const onAbort = () => {
      aborted = true;
      killProcess(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcess(child);
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number | null, errMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const effectiveStderr = aborted
        ? "Verification cancelled"
        : (stderr || errMessage || "").slice(0, 12000);
      resolve({
        name: definition.name,
        command: definition.command,
        required: definition.required !== false,
        passed: !timedOut && !aborted && exitCode === 0,
        exitCode,
        stdout: stdout.slice(0, 12000),
        stderr: effectiveStderr,
        durationMs: Date.now() - started,
        timedOut,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_BUFFER_BYTES) stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_BUFFER_BYTES) stderr += chunk.toString("utf-8");
    });
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
    child.on("error", (err) => finish(null, err.message));
  });
}

/**
 * Executes verification checks asynchronously (so MCP stdio, cancellation, and
 * Web UI remain responsive). When `PI_SANDBOX_MODE=docker`, checks run inside
 * the hardened container with `--network none`.
 */
export async function runVerificationPipeline(
  cwd: string,
  options: {
    timeoutMs?: number;
    commands?: Array<{ name: string; command: string; required?: boolean }>;
    signal?: AbortSignal;
  } = {}
): Promise<VerificationResult> {
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 120000, 15 * 60 * 1000));
  const commands = options.commands || defaultVerificationCommands(cwd);
  const checks: VerificationCheck[] = [];

  for (const definition of commands) {
    const check = await runCheckAsync(cwd, definition, timeoutMs, options.signal);
    checks.push(check);
    if (definition.required !== false && !check.passed) break;
  }

  return { passed: checks.every((check) => !check.required || check.passed), checks };
}
