import { resolve } from "node:path";

export type SandboxMode = "none" | "docker";

export interface SandboxInvocation {
  mode: SandboxMode;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const HOST_FS_ENV_KEYS_UPPER = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
]);

export function resolveSandboxMode(): SandboxMode {
  const raw = (process.env.PI_SANDBOX_MODE || "none").trim().toLowerCase();
  if (raw === "" || raw === "none") return "none";
  if (raw === "docker") return "docker";
  throw new Error(`Unsupported PI_SANDBOX_MODE '${raw}'. Expected 'none' or 'docker'.`);
}

function buildDockerArgs(
  cwd: string,
  workerEnv: NodeJS.ProcessEnv,
  network: string,
  innerArgs: string[]
): string[] {
  const image = (process.env.PI_SANDBOX_IMAGE || "").trim();
  if (!image) {
    throw new Error("PI_SANDBOX_MODE=docker requires PI_SANDBOX_IMAGE to be configured.");
  }

  const resolvedCwd = resolve(cwd);
  const dockerArgs = [
    "run",
    "--rm",
    "-i",
    "--workdir",
    "/workspace",
    "-v",
    `${resolvedCwd}:/workspace`,
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--network",
    network,
  ];

  for (const [key, value] of Object.entries(workerEnv)) {
    if (value === undefined) continue;
    if (HOST_FS_ENV_KEYS_UPPER.has(key.toUpperCase())) continue;
    dockerArgs.push("-e", key);
  }

  dockerArgs.push(image, ...innerArgs);
  return dockerArgs;
}

/**
 * Optionally wraps the worker binary invocation in a hardened Docker container.
 * Uses `--network none` by default unless `PI_SANDBOX_NETWORK` is explicitly set.
 * Environment variables are forwarded by name (`-e KEY`) so values do not appear
 * on the `docker run` command line.
 */
export function resolveSandboxInvocation(
  piBin: string,
  piArgs: string[],
  workerEnv: NodeJS.ProcessEnv,
  cwd: string
): SandboxInvocation {
  const mode = resolveSandboxMode();
  if (mode === "none") {
    return { mode: "none", command: piBin, args: piArgs, env: workerEnv };
  }

  const network = (process.env.PI_SANDBOX_NETWORK || "none").trim() || "none";
  return {
    mode: "docker",
    command: "docker",
    args: buildDockerArgs(cwd, workerEnv, network, [piBin, ...piArgs]),
    env: workerEnv,
  };
}

/**
 * Wraps a verification shell command inside the same hardened Docker container,
 * always forcing `--network none` so worker-modified tests cannot reach the network.
 */
export function resolveSandboxCommandInvocation(
  shellCommand: string,
  workerEnv: NodeJS.ProcessEnv,
  cwd: string
): SandboxInvocation {
  const mode = resolveSandboxMode();
  if (mode === "none") {
    return { mode: "none", command: shellCommand, args: [], env: workerEnv };
  }

  return {
    mode: "docker",
    command: "docker",
    args: buildDockerArgs(cwd, workerEnv, "none", ["sh", "-lc", shellCommand]),
    env: workerEnv,
  };
}
