#!/usr/bin/env node
/**
 * setup.mjs: Cross-platform installer and configurator for pi-agent-mcp.
 * Works on macOS, Linux, and Windows.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(SCRIPT_DIR, "..");
const MCP_SERVER_PATH = join(REPO_DIR, "build", "mcp.js");
const WEB_SERVER_PATH = join(REPO_DIR, "build", "web.js");

function findPiBinary() {
  if (process.env.PI_BIN && existsSync(process.env.PI_BIN)) return process.env.PI_BIN;
  const pathEnv = process.env.PATH || "";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];

  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `pi${ext}`);
      try {
        if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
        if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

console.log("==========================================================");
console.log("pi-agent-mcp: Cross-Platform Setup & Configurator");
console.log("==========================================================");

const majorNode = parseInt(process.versions.node.split(".")[0], 10);
if (majorNode < 20) {
  console.warn(`Warning: Node.js >= 20 is recommended (detected v${process.versions.node}).`);
}

const piBin = findPiBinary();
if (piBin) {
  let version = "";
  try {
    version = execFileSync(piBin, ["--version"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(piBin),
    }).trim();
  } catch {}
  console.log(`OK: Pi binary found: ${piBin}${version ? ` (${version})` : ""}`);
} else {
  console.warn("Warning: 'pi' binary not found in PATH. Set PI_BIN or install the pi CLI.");
}

console.log("Installing dependencies and compiling TypeScript...");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
for (const stepArgs of [["install"], ["run", "build"]]) {
  const res = spawnSync(npmCmd, stepArgs, {
    cwd: REPO_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}
console.log(`OK: Build completed (${MCP_SERVER_PATH}).`);
console.log(`OK: Web UI companion compiled (${WEB_SERVER_PATH}).`);

if (process.platform !== "win32") {
  for (const binFile of ["pi-live", "pi-live.js", "pi-stream.js"]) {
    const full = join(REPO_DIR, "bin", binFile);
    if (existsSync(full)) {
      try {
        chmodSync(full, 0o755);
      } catch {}
    }
  }
}

const geminiDir = join(homedir(), ".gemini");
if (existsSync(geminiDir)) {
  const agConfig = join(geminiDir, "config");
  const agentsDir = join(agConfig, "agents");
  const rulesDir = join(agConfig, "rules");
  const skillDir = join(agConfig, "skills", "pi-orchestration");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(rulesDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });

  // Clean up legacy dsh-era assets
  rmSync(join(agConfig, "skills", "dsh-orchestration"), { recursive: true, force: true });
  rmSync(join(agConfig, "rules", "freetoken-delegation.md"), { force: true });
  rmSync(join(agentsDir, "dsh-worker.md"), { force: true });

  const srcAgents = join(REPO_DIR, "integrations", "antigravity", "agents");
  if (existsSync(srcAgents)) {
    for (const file of readdirSync(srcAgents)) {
      if (file.endsWith(".md")) cpSync(join(srcAgents, file), join(agentsDir, file));
    }
  }
  const srcRule = join(REPO_DIR, "integrations", "antigravity", "rules", "AGENTS.md");
  if (existsSync(srcRule)) cpSync(srcRule, join(rulesDir, "AGENTS.md"));
  const srcSkill = join(
    REPO_DIR,
    "integrations",
    "antigravity",
    "skills",
    "pi-orchestration",
    "SKILL.md"
  );
  if (existsSync(srcSkill)) cpSync(srcSkill, join(skillDir, "SKILL.md"));

  const mcpConfigPath = join(agConfig, "mcp_config.json");
  if (existsSync(mcpConfigPath)) {
    let cfg = {};
    try {
      cfg = JSON.parse(readFileSync(mcpConfigPath, "utf-8"));
    } catch {}
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers["pi-agent"] = {
      command: "node",
      args: [MCP_SERVER_PATH],
      env: {
        OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
        OLLAMA_MODEL: "qwen2.5-coder:32b",
        PI_DEFAULT_PROVIDER: "ollama",
      },
    };
    writeFileSync(mcpConfigPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8");
    console.log(`OK: Updated ${mcpConfigPath}`);
  }
}

const sampleConfig = {
  mcpServers: {
    "pi-agent": {
      command: "node",
      args: [MCP_SERVER_PATH],
      env: {
        OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
        OLLAMA_MODEL: "qwen2.5-coder:32b",
        PI_DEFAULT_PROVIDER: "ollama",
      },
    },
  },
};

console.log("\nSetup complete! Add this to your MCP client config:\n");
console.log(JSON.stringify(sampleConfig, null, 2));
console.log("\nSee .env.example for custom servers, NVIDIA NIM, OpenRouter, and security flags.");
console.log("Web UI: npm run web (prints tokenized http://127.0.0.1:7081/?token=... URL on stderr)");
console.log("Doctor: npm run doctor");
