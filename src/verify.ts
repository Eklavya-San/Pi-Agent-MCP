import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizedEnvironment } from "./security.js";
import { evaluateCommandPolicy } from "./command-policy.js";
import { loadRepoConfig } from "./repo-config.js";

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

  // Make (only add if nothing more specific matched or Makefile explicitly has test:)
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

function shellCommandInvocation(command: string): { shell: string; args: string[] } {
  if (process.platform === "win32") {
    return { shell: "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { shell: "sh", args: ["-lc", command] };
}

export function runVerificationPipeline(
  cwd: string,
  options: {
    timeoutMs?: number;
    commands?: Array<{ name: string; command: string; required?: boolean }>;
  } = {}
): VerificationResult {
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 120000, 15 * 60 * 1000));
  const commands = options.commands || defaultVerificationCommands(cwd);
  const checks: VerificationCheck[] = [];

  for (const definition of commands) {
    const started = Date.now();
    const policyDecision = evaluateCommandPolicy(definition.command);
    if (!policyDecision.allowed) {
      checks.push({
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
      if (definition.required !== false) break;
      continue;
    }

    const { shell, args } = shellCommandInvocation(definition.command);
    const result = spawnSync(shell, args, {
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: sanitizedEnvironment(),
    });
    const timedOut = Boolean(
      result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
    );
    checks.push({
      name: definition.name,
      command: definition.command,
      required: definition.required !== false,
      passed: !timedOut && result.status === 0,
      exitCode: typeof result.status === "number" ? result.status : null,
      stdout: String(result.stdout || "").slice(0, 12000),
      stderr: String(result.stderr || result.error?.message || "").slice(0, 12000),
      durationMs: Date.now() - started,
      timedOut,
    });
    if (definition.required !== false && (timedOut || result.status !== 0)) break;
  }

  return { passed: checks.every((check) => !check.required || check.passed), checks };
}
