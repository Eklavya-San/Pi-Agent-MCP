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

const SHELL_CHAINING_RE = /(?:;|&&|\|\||\|`|`|\|\s|(?<!\|)\|(?!\|)|\$\(|<\(|>\(|[\r\n]|>|<)/;

function hasDangerousRm(command: string): boolean {
  // Match rm invocations anywhere across shell segments
  const rmSegments = command.match(/\brm\b[^;\n|&]*/gi) || [];
  for (const segment of rmSegments) {
    const tokens = segment.trim().split(/\s+/).slice(1);
    let hasRecursive = false;
    let hasForce = false;
    const targets: string[] = [];

    for (const token of tokens) {
      if (token === "--") continue;
      if (token === "--recursive") hasRecursive = true;
      else if (token === "--force") hasForce = true;
      else if (/^-[A-Za-z]+$/.test(token)) {
        if (/[rR]/.test(token)) hasRecursive = true;
        if (/f/.test(token)) hasForce = true;
      } else if (!token.startsWith("-")) {
        targets.push(token.replace(/^['"]|['"]$/g, ""));
      }
    }

    if (hasRecursive && hasForce) {
      for (const target of targets) {
        if (
          /^\/+\*?$/.test(target) ||
          /^~(?:\/\*?)?$/.test(target) ||
          /^\$(?:HOME|\{HOME\})(?:\/\*?)?$/i.test(target) ||
          /^%USERPROFILE%(?:\\\*?)?$/i.test(target)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

const DEFAULT_DENY_RULES: Array<{ label: string; pattern: RegExp }> = [
  // Catch `git push` even with global options like `git -C . push` or `git -c k=v push`
  { label: "git push", pattern: /\bgit\b(?:\s+-[^\s]+|\s+[^;\n|&]*?)?\s+push\b/i },
  {
    label: "curl/wget piped to shell",
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell|cmd)\b/i,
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

function matchesAllowEntry(commandLower: string, entryLower: string): boolean {
  if (commandLower === entryLower) return true;
  if (!commandLower.startsWith(entryLower)) return false;
  const nextChar = commandLower.charAt(entryLower.length);
  return /\s/.test(nextChar);
}

/**
 * Evaluates a shell command against built-in dangerous-command rules and
 * optional allow/deny lists. When an allowlist is active, shell chaining,
 * piping, substitution, and redirection operators are rejected and entries must
 * match at a command-prefix token boundary.
 *
 * NOTE: Text-based filtering is defense-in-depth only; real isolation requires
 * running both the worker and verification inside a container sandbox.
 */
export function evaluateCommandPolicy(
  command: string,
  policy: CommandPolicy = loadCommandPolicy()
): CommandPolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, reason: "Command is empty" };
  }

  if (hasDangerousRm(trimmed)) {
    return { allowed: false, reason: "Matches built-in deny rule (destructive rm -rf)" };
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
    if (SHELL_CHAINING_RE.test(trimmed)) {
      return {
        allowed: false,
        reason: "Shell chaining, piping, substitution, or redirection is blocked under allowlist",
      };
    }
    const permitted = policy.allow.some((entry) => {
      const needle = entry.trim().toLowerCase();
      return Boolean(needle && matchesAllowEntry(lower, needle));
    });
    if (!permitted) {
      return { allowed: false, reason: "Command does not match configured allowlist" };
    }
  }

  return { allowed: true };
}
