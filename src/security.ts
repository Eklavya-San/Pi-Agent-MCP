import { createHash, timingSafeEqual } from "node:crypto";

const ALLOWED_ENV_KEYS_UPPER = new Set([
  // Core POSIX / shell / runtime
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "NO_COLOR",
  "COLORTERM",
  "FORCE_COLOR",
  "NODE_ENV",
  "NPM_CONFIG_CACHE",
  // Windows runtime essentials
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

const ALLOWED_ENV_PREFIXES_UPPER = ["LC_", "XDG_"];
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseExtraAllowlist(extraAllowedKeys?: string[]): Set<string> {
  const fromEnv = (process.env.PI_WORKER_ENV_ALLOWLIST || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => VALID_ENV_KEY_RE.test(entry));
  const extra = new Set<string>();
  for (const key of fromEnv) extra.add(key.toUpperCase());
  for (const key of extraAllowedKeys || []) {
    const trimmed = key.trim();
    if (VALID_ENV_KEY_RE.test(trimmed)) extra.add(trimmed.toUpperCase());
  }
  return extra;
}

/**
 * Returns a strict allow-listed copy of `process.env` suitable for child worker
 * and verification subprocesses. Secrets and cloud/API tokens are excluded by
 * default unless explicitly passed through `PI_WORKER_ENV_ALLOWLIST` or
 * `extraAllowedKeys`.
 */
export function sanitizedEnvironment(extraAllowedKeys?: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const extra = parseExtraAllowlist(extraAllowedKeys);

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const allowed =
      ALLOWED_ENV_KEYS_UPPER.has(upper) ||
      ALLOWED_ENV_PREFIXES_UPPER.some((prefix) => upper.startsWith(prefix)) ||
      extra.has(upper);
    if (allowed) env[key] = value;
  }

  return env;
}

/**
 * Constant-time string comparison using SHA-256 digests so input lengths do
 * not leak timing information.
 */
export function safeEqualString(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf-8").digest();
  const digestB = createHash("sha256").update(b, "utf-8").digest();
  return timingSafeEqual(digestA, digestB);
}
