import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CommandPolicy {
  allow: string[];
  deny: string[];
}

export interface CommandPolicyDecision {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_DENY_RULES: Array<{ label: string; pattern: RegExp }> = [
  { label: "git push", pattern: /\bgit\s+push\b/i },
  {
    label: "rm -rf /",
    pattern: /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*)\s+\/(?:\s|\*|$)/i,
  },
  {
    label: "curl/wget piped to shell",
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i,
  },
  {
    label: "destructive system command",
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot)\b/i,
  },
  { label: "dd raw disk write", pattern: /\bdd\s+[^\n]*\bif=/i },
  { label: "fork bomb", pattern: /:\s*\(\s*\)\s*\{/ },
];

function parseListEnv(value?: string): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function loadCommandPolicy(): CommandPolicy {
  const policyFile =
    process.env.PI_COMMAND_POLICY_FILE || join(homedir(), ".pi-agent-mcp", "command-policy.json");

  let fileAllow: string[] = [];
  let fileDeny: string[] = [];

  if (existsSync(policyFile)) {
    try {
      const parsed = JSON.parse(readFileSync(policyFile, "utf-8"));
      fileAllow = readStringArray(parsed?.allow);
      fileDeny = readStringArray(parsed?.deny);
    } catch {
      // Ignore malformed optional policy file; built-in deny rules still apply.
    }
  }

  return {
    allow: [...fileAllow, ...parseListEnv(process.env.PI_COMMAND_ALLOWLIST)],
    deny: [...fileDeny, ...parseListEnv(process.env.PI_COMMAND_DENYLIST)],
  };
}

/**
 * Evaluates a shell command against built-in dangerous-command deny rules and
 * optional user-configured allow/deny substring lists. Deny always wins.
 */
export function evaluateCommandPolicy(
  command: string,
  policy: CommandPolicy = loadCommandPolicy()
): CommandPolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, reason: "Command is empty" };
  }

  for (const rule of DEFAULT_DENY_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, reason: `Matches built-in deny rule (${rule.label})` };
    }
  }

  const lower = trimmed.toLowerCase();

  for (const denied of policy.deny) {
    const needle = denied.trim().toLowerCase();
    if (needle && lower.includes(needle)) {
      return { allowed: false, reason: `Matches configured deny entry (${denied})` };
    }
  }

  if (policy.allow.length > 0) {
    const permitted = policy.allow.some((entry) => {
      const needle = entry.trim().toLowerCase();
      return Boolean(needle && lower.includes(needle));
    });
    if (!permitted) {
      return { allowed: false, reason: "Command does not match configured allowlist" };
    }
  }

  return { allowed: true };
}
