# Pi-Agent-MCP: Autonomous Dual-Agent Coding Engine

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node: >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![MCP Compatible](https://img.shields.io/badge/MCP-Compatible-purple.svg)](https://modelcontextprotocol.io)

> **Model Context Protocol (MCP) server connecting Google Antigravity, Claude Code, Cursor, and Cline to the Pi Coding Agent (`pi`) for local/free-model autonomous coding, isolated git worktrees, deterministic verification, live streaming, and dual-agent review.**

**Looking for internal design, sequence diagrams, and folder breakdown? Read the [Architecture & System Flow Guide](./ARCHITECTURE.md) and [Security Model](./SECURITY.md).**

---

## The Problem & The Solution

Frontier coding assistants are strong system architects, but using them to generate hundreds of lines of repetitive boilerplate, mechanical refactors, and iterative test fixes can be:
1. **Expensive**: Burns paid API tokens on mechanical edits.
2. **Prone to Self-Audit Blind Spots**: Without deterministic checks and an independent reviewer, single-pass edits can miss regressions.

### The Solution: Dual-Agent Architecture
**Pi-Agent-MCP** turns your primary AI into a **Lead Architect** and delegates implementation to the **Pi Coding Agent (`pi`)** running against your configured local or free model backend (Ollama, self-hosted OpenAI-compatible servers, NVIDIA NIM, or OpenRouter) inside an isolated git worktree under `.pi/worktrees/<task-id>`, followed by deterministic checks and an independent **Reviewer Agent**.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Architect as Primary AI (Antigravity / Claude / Cursor)
    participant Worker as Agent 1: Pi Worker (pi_run_task)
    participant Cluster as Model Backend (Ollama / NIM / OpenRouter / Custom)
    participant Reviewer as Agent 2: Reviewer & QA Verifier

    User->>Architect: "Migrate Form.tsx from MUI to shadcn"
    Note over Architect: Formulates concise intent brief.<br/>DOES NOT write replacement code.
    Architect->>Worker: pi_run_task(cwd, brief)
    Worker->>Cluster: Isolated worktree (.pi/worktrees/<id>) + autonomous edits
    Cluster-->>Worker: Modified files + git diff + verification result
    Worker->>Reviewer: Deterministic checks passed -> pi_review_task(diff, brief)
    Reviewer-->>Worker: APPROVED or NEEDS_REVISION (bounded retries)
    Worker-->>Architect: Structured task result, diff & review verdict
    Architect-->>User: Delivers completed, verified task
```

---

## Quickstart

### Prerequisites
- **Node.js** >= 20.0.0
- Pi CLI (`pi`) installed in `PATH` or configured via `PI_BIN`
- A supported model backend: Local Ollama, a self-hosted OpenAI-compatible server (`freetoken` provider), NVIDIA NIM, or OpenRouter.

Copy `.env.example` to see all supported environment variables and safe placeholder values.

---

### Step 1: Clone and Run Setup

```bash
git clone https://github.com/Eklavya-San/dsh-agent-mcp.git
cd dsh-agent-mcp
npm run setup   # cross-platform (macOS, Linux, Windows); or ./scripts/setup.sh
```

*(Note: the GitHub repository URL still uses its original name `dsh-agent-mcp`, while the npm package and CLI are `pi-agent-mcp`.)*

The installer will:
1. Install dependencies and compile TypeScript to `build/mcp.js` and `build/web.js`.
2. Mark `bin/pi-live` and `bin/pi-stream.js` executable.
3. If Google Antigravity is detected, install subagents (`pi-worker.md`, `reviewer-worker.md`), dual-agent rules (`AGENTS.md`), and the `pi-orchestration` skill into `~/.gemini/config/`, and remove legacy `dsh-worker.md` / `dsh-orchestration` files if present.
4. Register the `pi-agent` MCP server in `~/.gemini/config/mcp_config.json`.
5. Print the Web UI Dashboard URL (`http://127.0.0.1:7081`).

---

### Step 2: Configure Your AI Client

#### 1. Google Antigravity
`./scripts/setup.sh` configures `~/.gemini/config/mcp_config.json` automatically:

```json
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/pi-agent-mcp/build/mcp.js"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
```
*(Replace `/ABSOLUTE/PATH/TO/pi-agent-mcp` with your actual cloned directory path.)*

#### 2. Claude Desktop / Claude Code
- **Claude Desktop**: Add to `claude_desktop_config.json` (template in [`integrations/claude/claude_desktop_config.json`](./integrations/claude/claude_desktop_config.json)):
  ```json
  {
    "mcpServers": {
      "pi-agent": {
        "command": "node",
        "args": ["/ABSOLUTE/PATH/TO/pi-agent-mcp/build/mcp.js"],
        "env": {
          "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
          "OLLAMA_MODEL": "qwen2.5-coder:32b",
          "PI_DEFAULT_PROVIDER": "ollama"
        }
      }
    }
  }
  ```
- **Claude Code**: Copy [`integrations/claude/CLAUDE.md`](./integrations/claude/CLAUDE.md) to `~/.claude/CLAUDE.md` or your project root.

#### 3. Cursor
Add to `.cursor/mcp.json` (template in [`integrations/cursor/mcp.json`](./integrations/cursor/mcp.json)):
```json
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/pi-agent-mcp/build/mcp.js"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
```

#### 4. Cline (VS Code Extension)
Add to `cline_mcp_settings.json` (template in [`integrations/cline/cline_mcp_settings.json`](./integrations/cline/cline_mcp_settings.json)):
```json
{
  "mcpServers": {
    "pi-agent": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/pi-agent-mcp/build/mcp.js"],
      "env": {
        "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
        "OLLAMA_MODEL": "qwen2.5-coder:32b",
        "PI_DEFAULT_PROVIDER": "ollama"
      }
    }
  }
}
```

---

## Web Dashboard (Port 7081)

Pi-Agent-MCP includes a dark-mode visual web dashboard bound to **`http://127.0.0.1:7081`** by default.

### Key Features
- **Active Worker Monitoring & History**: Inspect running workers and persisted task history loaded from `~/.pi-agent-mcp/tasks.json` (configurable via `PI_TASK_STORE`).
- **Live Terminal Streaming (SSE)**: Watch task lifecycle and log deltas in real time via `/api/events`.
- **1-Click Task Cancellation**: Abort active workers via the UI or `POST /api/cancel`.
- **Dynamic Provider & Model Discovery**: Read and update `~/.pi/agent/models.json` and `~/.pi/agent/settings.json` without exposing API keys in public endpoints.
- **Provider Diagnostics**: Check endpoint reachability and latency via `POST /api/test-provider` and `GET /api/doctor`.

### Starting the Web Dashboard

```bash
# Start directly from CLI:
npm run web

# Or with a custom port:
node build/web.js --port 7081
```

Or manage it via MCP tools:
- `pi_web_start` — Spawns the Web Dashboard as a background daemon process.
- `pi_web_status` — Checks running status, port, PID, and active task count.
- `pi_web_stop` — Terminates the dashboard daemon process.

### REST & Event API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Obsidian dark-mode SPA dashboard (HTML/CSS/JS). |
| `GET` | `/api/status` | Server status, host, port, uptime, active tasks, and recent persisted task history. |
| `GET` | `/api/tasks` | Persisted task history (`?limit=50`, capped at 100). |
| `GET` | `/api/config` | Public provider/model config from `~/.pi/agent/` (API keys stripped). |
| `POST` | `/api/config` | Updates default provider/model or saves provider configuration. |
| `GET` | `/api/doctor` | System health check, `pi` binary info, and provider reachability. |
| `GET` | `/api/events` | Server-Sent Events (SSE) stream for live task lifecycle and log events. |
| `POST` | `/api/cancel` | Terminates an active worker process by `taskId` (`{ "taskId": "..." }`). |
| `POST` | `/api/test-provider` | Tests reachability and latency for a provider URL (`{ "url": "..." }`). |

See [SECURITY.md](./SECURITY.md) for `PI_WEB_HOST` and `PI_WEB_TOKEN` guidance.

---

## Model Backend Configuration

Pi-Agent-MCP reads dynamic provider configurations from `~/.pi/agent/models.json` and `~/.pi/agent/settings.json`, plus environment variables documented in [`.env.example`](./.env.example).

### Option A: Local Ollama (Default)
```json
"env": {
  "OLLAMA_BASE_URL": "http://127.0.0.1:11434/v1",
  "OLLAMA_MODEL": "qwen2.5-coder:32b",
  "PI_DEFAULT_PROVIDER": "ollama"
}
```

### Option B: Self-Hosted OpenAI-Compatible Server (`freetoken`)
No private endpoint is embedded in runtime defaults. Supply your own URL, model, and optional key:
```json
"env": {
  "FREETOKEN_BASE_URL": "https://your-model-server.example.com/v1",
  "FREETOKEN_MODEL": "your-model-id",
  "FREETOKEN_API_KEY": "your-api-key",
  "PI_DEFAULT_PROVIDER": "freetoken"
}
```

### Option C: NVIDIA NIM
Set `NVIDIA_NIM_API_KEY` (default endpoint: `https://integrate.api.nvidia.com/v1`, default model: `nvidia/nemotron-3.5-lightning-30b-a3b`).

### Option D: OpenRouter
Set `OPENROUTER_API_KEY` (default endpoint: `https://openrouter.ai/api/v1`, default model: `qwen/qwen3-coder`).

---

## Binary Resolution

`pi-agent-mcp` resolves the Pi executable in this order:
1. **Explicit `PI_BIN` environment variable**: Points to a custom `pi` binary or wrapper.
2. **System `PATH`**: Resolves `which pi`.

Verify your environment anytime with:
```bash
npm run doctor
```

---

## MCP Tools Exposed

| Tool | Deprecated Alias | Description |
| :--- | :--- | :--- |
| `pi_run_task` | `dsh_run_task` | Dispatches an autonomous coding task to `pi` inside an isolated `.pi/worktrees/<task-id>` worktree with verification, bounded retries, and review. |
| `pi_doctor` | `dsh_doctor` | Checks `pi` binary installation and tests endpoint reachability across configured providers. |
| `pi_list_providers` | — | Lists configured inference providers (without exposing API keys) with default models and base URLs. |
| `pi_cancel_task` | `dsh_cancel_task` | Terminates an active coding worker process by `taskId`. |
| `pi_list_active_tasks` | `dsh_list_active_tasks` | Lists currently active coding tasks with elapsed execution time and workspace path. |
| `pi_review_task` | `dsh_review_task` | Independent QA review tool that runs deterministic checks and requests structured JSON verdict approval (fail-closed). |
| `pi_web_start` | `dsh_web_start` | Starts the Web UI dashboard as a detached background daemon (`http://127.0.0.1:7081`). |
| `pi_web_status` | `dsh_web_status` | Checks whether the Web UI dashboard is running, port, PID, and active task count. |
| `pi_web_stop` | `dsh_web_stop` | Stops the running Web UI dashboard daemon process. |

> **Deprecation notice:** The `dsh_*` tool names and legacy `Dsh*` TypeScript aliases are kept for backward compatibility during this release and will be removed in the next release. Migrate configs and prompts to `pi_*`.

---

## Per-Repo Configuration (`.pi-agent.json`)

Repositories can customize verification commands and per-task limits by adding an optional `.pi-agent.json` at the workspace root (all commands still pass through `src/command-policy.ts`):

```json
{
  "verify": [{ "name": "tests", "command": "pytest -q", "required": true }],
  "maxIterations": 2,
  "timeoutMs": 600000,
  "maxOutputBytes": 2097152,
  "maxTokensEstimate": 250000
}
```

When `.pi-agent.json` is absent, verification auto-detects **Node/npm**, **Python (`pytest`)**, **Go**, **Rust**, **Maven**, **Gradle**, and **Make**.

---

## CLI Companion: `pi-live`

For visible streaming directly in your integrated terminal (macOS, Linux, and Windows):

```bash
node ./bin/pi-live.js --cwd "/path/to/project" "Refactor auth middleware to use JWT and verify with npm test"
```

---

## The Architect Prompting Doctrine

### Avoid (Micromanaging / Burning Paid Tokens)
```text
Replace lines 135-255 of Form.tsx with:
<Dialog open={open}>
  ... 150 lines of frontier LLM pre-written code ...
</Dialog>
```

### Prefer (High-Level Intent Brief)
```text
Task for src/components/Form.tsx:
1. Migrate the component modal and selects from MUI to shadcn/ui.
2. Maintain existing form state, submit handlers, and validation logic.
3. Replace MUI sx styling with Tailwind CSS utility classes.
4. Verify by running 'npm test'.
```

---

## Ready-to-Use Integrations

Copy-paste templates live in [`integrations/`](./integrations):
- **`integrations/antigravity/`**: Subagent definitions (`pi-worker.md`, `reviewer-worker.md`), dual-agent rules, `pi-orchestration` skill, and [setup guide](./integrations/antigravity/README.md).
- **`integrations/claude/`**: `CLAUDE.md` and `claude_desktop_config.json`.
- **`integrations/cursor/`**: `.cursorrules` and `mcp.json`.
- **`integrations/cline/`**: `cline_mcp_settings.json`.

---

## Benchmarks & Metrics

Measure pass rate, reviewer-approval rate, repair rounds, duration, estimated paid tokens saved, and reviewer false-approval rate:

```bash
npm run benchmark -- --mode dry-run                              # Validate 20 tasks + 6 audit diffs (CI-safe)
npm run benchmark -- --mode worker --provider ollama --model qwen2.5-coder:32b
npm run benchmark -- --mode reviewer-audit --provider nvidia-nim --model nvidia/nemotron-3.5-lightning-30b-a3b
```

See [benchmarks/README.md](./benchmarks/README.md) for details and comparison table commands. Live metrics are also served at `GET /api/metrics` and shown on the Web Dashboard.

---

## Development

```bash
npm run build         # Compile TypeScript to build/
npm run lint          # Run ESLint across src/ and tests/
npm run format:check  # Check Prettier formatting
npm test              # Run Vitest test suite
```

---

## License

MIT &copy; 2026 [Eklavya](https://github.com/Eklavya-San)
